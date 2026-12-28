import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import express from 'express';

const mockStore = new Map<string, Record<string, unknown>>();
const mockNotes = new Map<
  string,
  {
    id: string;
    userId: string;
    title: string;
    body: string;
    folder: string | null;
    tags: string[];
    pinned: boolean;
    version: number;
    archivedAt: Date | null;
    updatedAt: Date;
  }
>();
let nextNoteId = 1;
let mockUserMemoryFacts: Record<string, unknown> = {};
const mockRevisions: Array<{ id: string; noteId: string; version: number; title: string; body: string }> = [];

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    note: {
      findMany: jest.fn(async ({ where, take }: any) => {
        const idSet = Array.isArray(where?.id?.in) ? new Set<string>(where.id.in) : null;
        const rows = [...mockNotes.values()]
          .filter((n) => {
            if (n.userId !== where.userId) return false;
            if (where.archivedAt === null && n.archivedAt !== null) return false;
            if (idSet && !idSet.has(n.id)) return false;
            return true;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        return typeof take === 'number' ? rows.slice(0, take) : rows;
      }),
      create: jest.fn(async ({ data }: any) => {
        const id = `note-${nextNoteId++}`;
        const row = {
          id,
          userId: data.userId,
          title: data.title,
          body: data.body,
          folder: data.folder ?? null,
          tags: Array.isArray(data.tags) ? data.tags : [],
          pinned: data.pinned === true,
          version: 1,
          archivedAt: null,
          updatedAt: new Date(),
        };
        mockNotes.set(id, row);
        return { id, updatedAt: row.updatedAt };
      }),
      count: jest.fn(async ({ where }: any) =>
        [...mockNotes.values()].filter((n) => n.userId === where.userId).length,
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const existing = mockNotes.get(where.id);
        if (!existing || existing.userId !== where.userId) return { count: 0 };
        if (typeof where.version === 'number' && existing.version !== where.version) return { count: 0 };
        existing.title = data.title ?? existing.title;
        existing.body = data.body ?? existing.body;
        existing.folder = data.folder !== undefined ? data.folder : existing.folder;
        existing.tags = Array.isArray(data.tags) ? data.tags : existing.tags;
        existing.pinned = data.pinned !== undefined ? data.pinned : existing.pinned;
        existing.version += 1;
        existing.updatedAt = new Date();
        return { count: 1 };
      }),
    },
    noteRevision: {
      create: jest.fn(async ({ data }: any) => {
        const rev = { id: `rev-${mockRevisions.length + 1}`, noteId: data.noteId, version: data.version, title: data.title, body: data.body };
        mockRevisions.push(rev);
        return rev;
      }),
      findMany: jest.fn(async ({ where, take }: any) => {
        const rows = mockRevisions
          .filter((r) => r.noteId === where.noteId)
          .sort((a, b) => b.version - a.version);
        return typeof take === 'number' ? rows.slice(0, take) : rows;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        let count = 0;
        for (let i = mockRevisions.length - 1; i >= 0; i -= 1) {
          const r = mockRevisions[i];
          if (r.noteId === where.noteId && typeof where.version?.lt === 'number' && r.version < where.version.lt) {
            mockRevisions.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      }),
    },
    userMemory: {
      findUnique: jest.fn(async () => ({ facts: mockUserMemoryFacts })),
    },
  },
}));

jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join('/')}::${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, val: Record<string, unknown>) => {
    mockStore.set(`${ns.join('/')}::${key}`, val);
  }),
}));

jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) => {
    if (req.user?.isChild) {
      res.status(403).json({ success: false, error: 'Child accounts cannot access this feature' });
      return;
    }
    next();
  },
}));

jest.mock('../../../config/env', () => ({
  env: { NODE_ENV: 'test' },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../view/view-mode', () => ({
  isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN',
}));

import {
  extractInlineTags,
  extractWikilinks,
  parseObsidianMarkdown,
  renderObsidianNote,
} from './obsidian-markdown';
import {
  getObsidianVaultStatus,
  isSensitiveMemoryFact,
  OBSIDIAN_LIMITS,
  saveObsidianVaultConfig,
  syncObsidianVault,
  validateVaultPathLexical,
} from './obsidian-vault-sync.service';
import obsidianVaultRoutes from './obsidian-vault.routes';
import { errorHandler } from '../../../middleware/error-handler';

function makeTempVault(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'digby-obsidian-test-'));
}

describe('obsidian-markdown parser & renderer', () => {
  it('round-trips YAML frontmatter while preserving user custom properties, wikilinks, and inline tags', () => {
    const raw = [
      '---',
      'title: "Architecture Notes"',
      'tags:',
      '  - architecture',
      '  - local-first',
      'status: draft',
      'rating: 5',
      '---',
      '',
      'See [[Knowledge Graph|KG]] and [[PageIndex#Section 1]] for #backend/memory details.',
      '',
      '```md',
      '[[NotALink]] #not-a-tag',
      '```',
    ].join('\n');

    const parsed = parseObsidianMarkdown(raw, 'Fallback');
    expect(parsed.title).toBe('Architecture Notes');
    expect(parsed.tags).toEqual(['architecture', 'local-first', 'backend/memory']);
    expect(parsed.wikilinks).toEqual(['Knowledge Graph', 'PageIndex']);
    expect(parsed.frontmatter.status).toBe('draft');
    expect(parsed.frontmatter.rating).toBe('5');

    const rendered = renderObsidianNote({
      id: 'note-42',
      title: parsed.title,
      body: parsed.body,
      folder: 'Engineering',
      tags: parsed.tags,
      pinned: true,
      extraFrontmatter: parsed.frontmatter,
    });
    expect(rendered.markdown).toContain('digby_id: note-42');
    expect(rendered.markdown).toContain('status: draft');
    expect(rendered.markdown).toContain('rating: 5');

    const reparsed = parseObsidianMarkdown(rendered.markdown, 'Fallback');
    expect(reparsed.digbyId).toBe('note-42');
    expect(reparsed.digbyHash).toBe(rendered.hash);
    expect(reparsed.pinned).toBe(true);
    expect(reparsed.folder).toBe('Engineering');
  });

  it('extracts wikilinks and inline tags ignoring code blocks and URL fragments', () => {
    expect(extractWikilinks('Link [[Alpha]] and `[[Beta]]` and [[Alpha|alias]]')).toEqual(['Alpha']);
    expect(extractInlineTags('Tagged #alpha and #beta/sub not https://example.test/#frag')).toEqual([
      'alpha',
      'beta/sub',
    ]);
  });
});

describe('obsidian-vault-sync service', () => {
  let vaultDir: string;
  let outsideDir: string;

  beforeEach(() => {
    mockStore.clear();
    mockNotes.clear();
    nextNoteId = 1;
    mockUserMemoryFacts = {};
    vaultDir = makeTempVault();
    outsideDir = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('rejects unsafe, relative, root, home, and hidden system vault paths fail-closed', () => {
    expect(validateVaultPathLexical('relative/vault').ok).toBe(false);
    expect(validateVaultPathLexical('/').ok).toBe(false);
    expect(validateVaultPathLexical('/etc/vault').ok).toBe(false);
    expect(validateVaultPathLexical('/home/alice').ok).toBe(false);
    expect(validateVaultPathLexical('/tmp/my-vault/.obsidian').ok).toBe(false);
    expect(validateVaultPathLexical('/tmp/my-vault/.ssh').ok).toBe(false);
    expect(validateVaultPathLexical(vaultDir).ok).toBe(true);
  });

  it('exports Digby notes + non-secret memory, imports Obsidian notes, and handles 3-way conflicts + tombstones', async () => {
    const userId = 'user-1';
    mockNotes.set('note-existing', {
      id: 'note-existing',
      userId,
      title: 'Project Plan',
      body: 'Initial plan with [[Roadmap]].',
      folder: 'Work',
      tags: ['planning'],
      pinned: false,
      version: 1,
      archivedAt: null,
      updatedAt: new Date('2026-12-01T00:00:00Z'),
    });
    mockUserMemoryFacts = {
      timezone: 'America/Vancouver',
      preferred_language: 'English',
      api_key_secret: 'must-never-export',
    };

    // Pre-existing Obsidian note + ignored .obsidian/ + symlink escaping vault
    fs.mkdirSync(path.join(vaultDir, 'Ideas'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, '.obsidian', 'plugins.md'), '# internal config', 'utf8');
    fs.writeFileSync(
      path.join(vaultDir, 'Ideas', 'Local First.md'),
      '---\nowner: alice\n---\n\nBuild [[Digby]] with #selfhost notes.\n',
      'utf8',
    );
    const outsideFile = path.join(outsideDir, 'escape.md');
    fs.writeFileSync(outsideFile, '# secret outside vault', 'utf8');
    fs.symlinkSync(outsideFile, path.join(vaultDir, 'escape-link.md'));

    await saveObsidianVaultConfig(userId, {
      enabled: true,
      vaultPath: vaultDir,
      direction: 'bidirectional',
      includeMemory: true,
    });

    // Dry-run makes zero disk/DB changes
    const dry = await syncObsidianVault(userId, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.importedNotes).toBe(1);
    expect(dry.exportedNotes).toBe(1);
    expect(dry.exportedMemoryFacts).toBe(2);
    expect(fs.existsSync(path.join(vaultDir, 'Digby', 'Notes', 'Work', 'Project Plan.md'))).toBe(false);

    // Real sync 1: imports Local First.md (ignores .obsidian & escape symlink), exports Project Plan + Memory
    const run1 = await syncObsidianVault(userId);
    expect(run1.importedNotes).toBe(1);
    expect(run1.exportedNotes).toBe(1);
    expect(run1.exportedMemoryFacts).toBe(2);
    expect(run1.conflicts).toEqual([]);
    expect(mockNotes.size).toBe(2);

    const exportedPlanPath = path.join(vaultDir, 'Digby', 'Notes', 'Work', 'Project Plan.md');
    expect(fs.existsSync(exportedPlanPath)).toBe(true);
    const memPath = path.join(vaultDir, 'Digby', 'Memory', 'Digby Memory.md');
    const memText = fs.readFileSync(memPath, 'utf8');
    expect(memText).toContain('America/Vancouver');
    expect(memText).not.toContain('must-never-export');

    // Sync 2 immediately after: idempotent (no duplicate imports/exports)
    const run2 = await syncObsidianVault(userId);
    expect(run2.importedNotes).toBe(0);
    expect(run2.updatedNotes).toBe(0);
    expect(run2.exportedNotes).toBe(0);
    expect(run2.conflicts).toEqual([]);

    // 3-way conflict: modify BOTH Digby and Obsidian sides of Project Plan
    const livePlan = mockNotes.get('note-existing')!;
    livePlan.body = 'Digby side edit.';
    const vaultPlanRaw = fs.readFileSync(exportedPlanPath, 'utf8');
    fs.writeFileSync(exportedPlanPath, vaultPlanRaw.replace('Initial plan with [[Roadmap]].', 'Obsidian side edit.'), 'utf8');

    const run3 = await syncObsidianVault(userId);
    expect(run3.conflicts).toHaveLength(1);
    expect(run3.conflicts[0].noteId).toBe('note-existing');
    expect(run3.conflicts[0].conflictFilePath).toBe('Digby/Notes/Work/Project Plan.digby-conflict.md');
    expect(fs.existsSync(path.join(vaultDir, 'Digby/Notes/Work/Project Plan.digby-conflict.md'))).toBe(true);
    // Neither side silently clobbered the other
    expect(mockNotes.get('note-existing')!.body).toBe('Digby side edit.');
    expect(fs.readFileSync(exportedPlanPath, 'utf8')).toContain('Obsidian side edit.');

    // Anti-resurrection tombstone: delete/archive note in Digby, keep stale vault file -> must not resurrect
    mockNotes.delete('note-existing');
    const run4 = await syncObsidianVault(userId);
    expect(run4.skippedTombstoned).toBeGreaterThanOrEqual(1);
    expect(mockNotes.has('note-existing')).toBe(false);
    expect(mockNotes.size).toBe(1);
  });

  it('prevents filename collisions when two Digby notes share the same title', async () => {
    const userId = 'user-collision';
    mockNotes.set('note-aaaa1111', {
      id: 'note-aaaa1111',
      userId,
      title: 'Weekly Sync',
      body: 'First',
      folder: null,
      tags: [],
      pinned: false,
      version: 1,
      archivedAt: null,
      updatedAt: new Date(),
    });
    mockNotes.set('note-bbbb2222', {
      id: 'note-bbbb2222',
      userId,
      title: 'Weekly Sync',
      body: 'Second',
      folder: null,
      tags: [],
      pinned: false,
      version: 1,
      archivedAt: null,
      updatedAt: new Date(),
    });
    await saveObsidianVaultConfig(userId, { enabled: true, vaultPath: vaultDir, direction: 'export_only', includeMemory: false });
    const res = await syncObsidianVault(userId);
    expect(res.exportedNotes).toBe(2);
    const notesDir = path.join(vaultDir, 'Digby', 'Notes');
    expect(fs.readdirSync(notesDir).sort()).toHaveLength(2);
  });

  it('import_only is idempotent across repeated syncs, updates in place on vault edits, and respects tombstones without modifying disk', async () => {
    const userId = 'user-import-only';
    const filePath = path.join(vaultDir, 'Research.md');
    const originalContent = '# Research\n\nFirst draft of research notes.\n';
    fs.writeFileSync(filePath, originalContent, 'utf8');

    await saveObsidianVaultConfig(userId, {
      enabled: true,
      vaultPath: vaultDir,
      direction: 'import_only',
      includeMemory: false,
    });

    // Sync 1 imports once without mutating the vault file
    const r1 = await syncObsidianVault(userId);
    expect(r1.importedNotes).toBe(1);
    expect(r1.updatedNotes).toBe(0);
    expect(mockNotes.size).toBe(1);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(originalContent);

    // Sync 2 is 100% idempotent (zero duplicates!)
    const r2 = await syncObsidianVault(userId);
    expect(r2.importedNotes).toBe(0);
    expect(r2.updatedNotes).toBe(0);
    expect(r2.skippedUnchanged).toBe(1);
    expect(mockNotes.size).toBe(1);

    // Editing the vault file updates the existing Digby note in place
    fs.writeFileSync(filePath, '# Research\n\nSecond draft with new insights.\n', 'utf8');
    const r3 = await syncObsidianVault(userId);
    expect(r3.importedNotes).toBe(0);
    expect(r3.updatedNotes).toBe(1);
    expect(mockNotes.size).toBe(1);
    expect([...mockNotes.values()][0].body).toContain('Second draft');

    // Deleting the note in Digby tombstones it so import_only never resurrects it
    mockNotes.clear();
    const r4 = await syncObsidianVault(userId);
    expect(r4.importedNotes).toBe(0);
    expect(r4.skippedTombstoned).toBe(1);
    expect(mockNotes.size).toBe(0);
  });

  it('filters broadened secret keys and credential-shaped values, skips >256KB files, preserves claimedRels across deleted files, and rejects concurrent syncs (409)', async () => {
    // 1. Broadened secret key & value filter (synthetic dynamic placeholders to keep fixture clean)
    const synthOpenAi = ['sk', 'a'.repeat(24)].join('-');
    const synthGhp = ['ghp', 'b'.repeat(30)].join('_');
    const synthAws = ['AKIA', 'A'.repeat(16)].join('');
    expect(isSensitiveMemoryFact('openai_key', 'plain')).toBe(true);
    expect(isSensitiveMemoryFact('stripe_key', 'plain')).toBe(true);
    expect(isSensitiveMemoryFact('github_pat', 'plain')).toBe(true);
    expect(isSensitiveMemoryFact('ssh_key', 'plain')).toBe(true);
    expect(isSensitiveMemoryFact('user_credential', 'plain')).toBe(true);
    expect(isSensitiveMemoryFact('notes', synthOpenAi)).toBe(true);
    expect(isSensitiveMemoryFact('notes', synthGhp)).toBe(true);
    expect(isSensitiveMemoryFact('notes', synthAws)).toBe(true);
    expect(isSensitiveMemoryFact('timezone', 'America/Vancouver')).toBe(false);

    // 2. Oversized (>256 KB) markdown file is skipped cleanly
    const userId = 'user-edges';
    fs.writeFileSync(path.join(vaultDir, 'Huge.md'), 'x'.repeat(OBSIDIAN_LIMITS.maxFileBytes + 1024), 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'Small.md'), '# Small\n\nOk.\n', 'utf8');
    await saveObsidianVaultConfig(userId, { enabled: true, vaultPath: vaultDir, direction: 'import_only', includeMemory: false });
    const sizeRes = await syncObsidianVault(userId);
    expect(sizeRes.importedNotes).toBe(1);

    // 3. claimedRels seeds from prev.relPath so deleting note A's file never lets same-title note B overwrite A's path
    const colUser = 'user-deleted-rel';
    mockNotes.set('note-orig-1111', {
      id: 'note-orig-1111', userId: colUser, title: 'Roadmap', body: 'Original', folder: null,
      tags: [], pinned: false, version: 1, archivedAt: null, updatedAt: new Date(),
    });
    await saveObsidianVaultConfig(colUser, { enabled: true, vaultPath: vaultDir, direction: 'export_only', includeMemory: false });
    await syncObsidianVault(colUser);
    const origFile = path.join(vaultDir, 'Digby', 'Notes', 'Roadmap.md');
    expect(fs.existsSync(origFile)).toBe(true);
    fs.unlinkSync(origFile); // deleted from disk while still live in Digby
    mockNotes.set('note-next-2222', {
      id: 'note-next-2222', userId: colUser, title: 'Roadmap', body: 'Brand new', folder: null,
      tags: [], pinned: false, version: 1, archivedAt: null, updatedAt: new Date(),
    });
    await syncObsidianVault(colUser);
    const exportedFiles = fs.readdirSync(path.join(vaultDir, 'Digby', 'Notes')).sort();
    expect(exportedFiles).toEqual(['Roadmap-note-nex.md', 'Roadmap.md']);

    // 4. Concurrent sync for the same user is rejected with 409
    const prismaMod = (await import('../../../config/database')).default as any;
    let release!: () => void;
    prismaMod.note.findMany.mockImplementationOnce(() => new Promise((r) => { release = () => r([]); }));
    const p1 = syncObsidianVault(colUser, { dryRun: true });
    await new Promise((r) => setImmediate(r));
    await expect(syncObsidianVault(colUser, { dryRun: true })).rejects.toMatchObject({ statusCode: 409 });
    release();
    await p1;
  });

  it('clears tombstones when an archived note is restored and produces zero false tombstones with 501 live notes (MAJOR 1)', async () => {
    const restoreUser = 'user-archive-restore';
    const restoreVault = makeTempVault();
    try {
      const mdPath = path.join(restoreVault, 'Restorable.md');
      fs.writeFileSync(mdPath, '# Restorable\n\nInitial content.\n', 'utf8');
      await saveObsidianVaultConfig(restoreUser, {
        enabled: true,
        vaultPath: restoreVault,
        direction: 'bidirectional',
        includeMemory: false,
      });

      const first = await syncObsidianVault(restoreUser);
      expect(first.importedNotes).toBe(1);
      const note = [...mockNotes.values()].find((n) => n.userId === restoreUser)!;
      expect(note).toBeDefined();

      // Archive in Digby -> sync marks tombstone
      note.archivedAt = new Date();
      await syncObsidianVault(restoreUser);
      const stateAfterArchive = mockStore.get(`obsidian-vault-plugin/user/${restoreUser}::sync-state`) as any;
      expect(stateAfterArchive.entries[note.id].tombstoned).toBe(true);

      // Restore in Digby -> edit vault file -> sync clears tombstone and updates note cleanly
      note.archivedAt = null;
      const stampedContent = fs.readFileSync(mdPath, 'utf8');
      fs.writeFileSync(mdPath, stampedContent.replace('Initial content.', 'Edited after restore.'), 'utf8');
      const afterRestore = await syncObsidianVault(restoreUser);
      expect(afterRestore.skippedTombstoned).toBe(0);
      expect(afterRestore.updatedNotes).toBe(1);
      expect(note.body).toContain('Edited after restore.');
      const stateAfterRestore = mockStore.get(`obsidian-vault-plugin/user/${restoreUser}::sync-state`) as any;
      expect(stateAfterRestore.entries[note.id].tombstoned).toBeUndefined();
    } finally {
      fs.rmSync(restoreVault, { recursive: true, force: true });
    }

    // 501 live notes: note #501 (oldest, outside take: 500 export page) must NOT be falsely tombstoned
    const manyUser = 'user-501-notes';
    const manyVault = makeTempVault();
    try {
      const oldestPath = path.join(manyVault, 'Oldest.md');
      fs.writeFileSync(oldestPath, '# Oldest\n\nOriginal oldest body.\n', 'utf8');
      await saveObsidianVaultConfig(manyUser, {
        enabled: true,
        vaultPath: manyVault,
        direction: 'bidirectional',
        includeMemory: false,
      });

      const init = await syncObsidianVault(manyUser);
      expect(init.importedNotes).toBe(1);
      const oldestNote = [...mockNotes.values()].find((n) => n.userId === manyUser)!;
      oldestNote.updatedAt = new Date('2025-01-01T00:00:00Z');

      // Add 500 newer live notes so oldestNote falls outside the top-500 export query
      const baseMs = Date.parse('2026-06-01T00:00:00Z');
      for (let i = 0; i < OBSIDIAN_LIMITS.maxFilesPerSync; i += 1) {
        const id = `newer-${i}`;
        mockNotes.set(id, {
          id,
          userId: manyUser,
          title: `Newer ${i}`,
          body: `Body ${i}`,
          folder: null,
          tags: [],
          pinned: false,
          version: 1,
          archivedAt: null,
          updatedAt: new Date(baseMs + i * 1000),
        });
      }

      // Edit oldest note in vault and sync (import_only so we don't write 500 files on disk)
      await saveObsidianVaultConfig(manyUser, {
        enabled: true,
        vaultPath: manyVault,
        direction: 'import_only',
        includeMemory: false,
      });
      const prevRaw = fs.readFileSync(oldestPath, 'utf8');
      fs.writeFileSync(oldestPath, prevRaw.replace('Original oldest body.', 'Updated oldest body.'), 'utf8');
      const res501 = await syncObsidianVault(manyUser);
      expect(res501.skippedTombstoned).toBe(0);
      expect(res501.updatedNotes).toBe(1);
      expect(oldestNote.body).toContain('Updated oldest body.');
      const st501 = mockStore.get(`obsidian-vault-plugin/user/${manyUser}::sync-state`) as any;
      expect(st501.entries[oldestNote.id].tombstoned).toBeUndefined();
    } finally {
      fs.rmSync(manyVault, { recursive: true, force: true });
    }
  });

  it('bidirectional first sync preserves block scalars, nested YAML maps, and comments byte-for-byte (MAJOR 2)', async () => {
    const richUser = 'user-rich-yaml';
    const richVault = makeTempVault();
    try {
      const richMd = [
        '---',
        '# Personal frontmatter comment',
        'title: Rich YAML Note',
        'summary: |',
        '  First line of multi-line block scalar',
        '  Second line preserved verbatim',
        'author:',
        '  name: Ada Lovelace',
        '  role: Systems Architect',
        '"custom.key/v1": keep-me',
        'tags:',
        '  - research',
        '---',
        '',
        '# Rich YAML Note',
        '',
        'Body paragraph with [[Wikilink]].',
        '',
      ].join('\n');
      const richPath = path.join(richVault, 'Rich.md');
      fs.writeFileSync(richPath, richMd, 'utf8');

      await saveObsidianVaultConfig(richUser, {
        enabled: true,
        vaultPath: richVault,
        direction: 'bidirectional',
        includeMemory: false,
      });

      const r1 = await syncObsidianVault(richUser);
      expect(r1.importedNotes).toBe(1);
      const afterStamp = fs.readFileSync(richPath, 'utf8');
      expect(afterStamp).toContain('digby_id: note-');
      expect(afterStamp).toContain('digby_hash:');
      // Every complex YAML construct survived byte-for-byte
      expect(afterStamp).toContain('# Personal frontmatter comment');
      expect(afterStamp).toContain('summary: |\n  First line of multi-line block scalar\n  Second line preserved verbatim');
      expect(afterStamp).toContain('author:\n  name: Ada Lovelace\n  role: Systems Architect');
      expect(afterStamp).toContain('"custom.key/v1": keep-me');
      expect(afterStamp).toContain('Body paragraph with [[Wikilink]].');

      // Re-syncing immediately is a clean no-op
      const r2 = await syncObsidianVault(richUser);
      expect(r2.importedNotes).toBe(0);
      expect(r2.updatedNotes).toBe(0);
      expect(r2.skippedUnchanged).toBeGreaterThanOrEqual(1);

      // MAJOR (round 3): edit the note in Digby and export back -> all four rich YAML constructs survive byte-for-byte!
      const liveRich = [...mockNotes.values()].find((n) => n.userId === richUser)!;
      liveRich.body = '# Rich YAML Note\n\nUpdated from Digby Notes page.';
      liveRich.updatedAt = new Date(Date.now() + 5000);
      const r3 = await syncObsidianVault(richUser);
      expect(r3.exportedNotes).toBe(1);
      const afterExport = fs.readFileSync(richPath, 'utf8');
      expect(afterExport).toContain('Updated from Digby Notes page.');
      expect(afterExport).toContain('# Personal frontmatter comment');
      expect(afterExport).toContain('summary: |\n  First line of multi-line block scalar\n  Second line preserved verbatim');
      expect(afterExport).toContain('author:\n  name: Ada Lovelace\n  role: Systems Architect');
      expect(afterExport).toContain('"custom.key/v1": keep-me');

      // BOM-prefixed frontmatter is detected cleanly without prepending a duplicate block
      const bomPath = path.join(richVault, 'BomNote.md');
      fs.writeFileSync(bomPath, '\uFEFF---\ntitle: BOM Note\n---\n\nHello BOM.\n', 'utf8');
      const rBom = await syncObsidianVault(richUser);
      expect(rBom.importedNotes).toBe(1);
      const bomAfter = fs.readFileSync(bomPath, 'utf8');
      expect(bomAfter.match(/^---$/gm)?.length).toBe(2);
      expect(bomAfter).toContain('title: BOM Note');
      expect(bomAfter).toContain('digby_id:');

      // Optimistic concurrency: stale version on concurrent Notes-page save produces conflict instead of silent overwrite
      const staleUser = 'user-version-race';
      const staleVault = makeTempVault();
      try {
        const racePath = path.join(staleVault, 'Race.md');
        fs.writeFileSync(racePath, '# Race\n\nOriginal.\n', 'utf8');
        await saveObsidianVaultConfig(staleUser, { enabled: true, vaultPath: staleVault, direction: 'bidirectional', includeMemory: false });
        await syncObsidianVault(staleUser);
        const raceNote = [...mockNotes.values()].find((n) => n.userId === staleUser)!;
        // Simulate vault edit + concurrent version bump in DB right as updateMany executes
        fs.writeFileSync(racePath, fs.readFileSync(racePath, 'utf8').replace('Original.', 'Vault edit.'), 'utf8');
        const prismaMod = (await import('../../../config/database')).default as any;
        prismaMod.note.updateMany.mockResolvedValueOnce({ count: 0 });
        const raceRes = await syncObsidianVault(staleUser);
        expect(raceRes.conflicts).toHaveLength(1);
        expect(raceRes.updatedNotes).toBe(0);
        expect(raceNote.body).toBe('# Race\n\nOriginal.');
      } finally {
        fs.rmSync(staleVault, { recursive: true, force: true });
      }

      // Stale memory mirror removed when all memory facts are deleted/filtered
      const memUser = 'user-mem-clear';
      const memVault = makeTempVault();
      try {
        mockUserMemoryFacts = { city: 'Victoria' };
        await saveObsidianVaultConfig(memUser, { enabled: true, vaultPath: memVault, direction: 'export_only', includeMemory: true });
        await syncObsidianVault(memUser);
        const memFile = path.join(memVault, 'Digby', 'Memory', 'Digby Memory.md');
        expect(fs.existsSync(memFile)).toBe(true);
        mockUserMemoryFacts = {};
        await syncObsidianVault(memUser);
        expect(fs.existsSync(memFile)).toBe(false);
      } finally {
        fs.rmSync(memVault, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(richVault, { recursive: true, force: true });
    }
  });

  it('never overwrites tracked exported files skipped by the 500-file walk cap or >256KB cap, and reports truncated (MAJOR round 4)', async () => {
    const capUser = 'user-500-decoy';
    const capVault = makeTempVault();
    try {
      mockNotes.set('note-cap-1', {
        id: 'note-cap-1',
        userId: capUser,
        title: 'Protected Note',
        body: 'Initial Digby body.',
        folder: null,
        tags: ['work'],
        pinned: false,
        version: 1,
        archivedAt: null,
        updatedAt: new Date(),
      });
      await saveObsidianVaultConfig(capUser, {
        enabled: true,
        vaultPath: capVault,
        direction: 'bidirectional',
        includeMemory: false,
      });

      // Run 1: exports Protected Note cleanly
      const r1 = await syncObsidianVault(capUser);
      expect(r1.exportedNotes).toBe(1);
      expect(r1.truncated).toBe(false);
      const exportedPath = path.join(capVault, 'Digby', 'Notes', 'Protected Note.md');
      // User adds custom YAML frontmatter + Obsidian-side edit
      const withCustom = fs.readFileSync(exportedPath, 'utf8')
        .replace('---\n\n', 'aliases:\n  - Keep Me\ncssclasses: [editorial]\n---\n\n')
        .replace('Initial Digby body.', 'Obsidian-side prose that must never be clobbered.');
      fs.writeFileSync(exportedPath, withCustom, 'utf8');

      // Populate 500 decoy .md files in Archive/ (sorts before Digby/), saturating the walk cap
      const archiveDir = path.join(capVault, 'Archive');
      fs.mkdirSync(archiveDir, { recursive: true });
      for (let i = 0; i < OBSIDIAN_LIMITS.maxFilesPerSync; i += 1) {
        fs.writeFileSync(path.join(archiveDir, `decoy-${String(i).padStart(3, '0')}.md`), `# Decoy ${i}\n`, 'utf8');
      }
      // Also edit Digby side so export would want to write Protected Note.md
      mockNotes.get('note-cap-1')!.body = 'Digby edit while walk is saturated.';

      // Switch to export_only so we don't import 500 decoys; verify Protected Note.md stays BYTE-IDENTICAL
      await saveObsidianVaultConfig(capUser, {
        enabled: true,
        vaultPath: capVault,
        direction: 'export_only',
        includeMemory: false,
      });
      const r2 = await syncObsidianVault(capUser);
      expect(r2.truncated).toBe(true);
      expect(r2.exportedNotes).toBe(0);
      expect(r2.skippedFiles).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(exportedPath, 'utf8')).toBe(withCustom);
    } finally {
      fs.rmSync(capVault, { recursive: true, force: true });
    }
  });

  it('guards untracked user files at export targets, skips duplicate digby_id copies, prunes tombstones & revisions, blocks oversize bodies, and blocks dir-symlink/exportSubdir escapes', async () => {
    // 1. Untracked user file at export target is never overwritten (Minor 2)
    const u1 = 'user-untracked-target';
    const v1 = makeTempVault();
    try {
      const targetDir = path.join(v1, 'Digby', 'Notes');
      fs.mkdirSync(targetDir, { recursive: true });
      const userFile = path.join(targetDir, 'Journal.md');
      const userOriginal = '---\ncustom: mine\n---\n\nPersonal journal entry.\n';
      fs.writeFileSync(userFile, userOriginal, 'utf8');
      mockNotes.set('note-journal-1', {
        id: 'note-journal-1', userId: u1, title: 'Journal', body: 'Digby note', folder: null,
        tags: [], pinned: false, version: 1, archivedAt: null, updatedAt: new Date(),
      });
      await saveObsidianVaultConfig(u1, { enabled: true, vaultPath: v1, direction: 'export_only', includeMemory: false });
      const res = await syncObsidianVault(u1);
      expect(res.exportedNotes).toBe(0);
      expect(res.skippedFiles).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(userFile, 'utf8')).toBe(userOriginal);
    } finally {
      fs.rmSync(v1, { recursive: true, force: true });
    }

    // 2. Duplicate file sharing digby_id does not clobber canonical file's edit (Minor 1)
    const u2 = 'user-dup-id';
    const v2 = makeTempVault();
    try {
      const orig = path.join(v2, 'Plan.md');
      fs.writeFileSync(orig, '# Plan\n\nOriginal.\n', 'utf8');
      await saveObsidianVaultConfig(u2, { enabled: true, vaultPath: v2, direction: 'bidirectional', includeMemory: false });
      await syncObsidianVault(u2);
      const stamped = fs.readFileSync(orig, 'utf8');
      // Duplicate file in Obsidian and edit both differently
      fs.writeFileSync(orig, stamped.replace('Original.', 'Canonical edit.'), 'utf8');
      fs.writeFileSync(path.join(v2, 'Plan 1.md'), stamped.replace('Original.', 'Duplicate copy edit.'), 'utf8');
      const dupRes = await syncObsidianVault(u2);
      expect(dupRes.updatedNotes).toBe(1);
      expect(dupRes.skippedFiles).toBeGreaterThanOrEqual(1);
      const livePlan = [...mockNotes.values()].find((n) => n.userId === u2)!;
      expect(livePlan.body).toContain('Canonical edit.');
      expect(livePlan.body).not.toContain('Duplicate copy edit.');
    } finally {
      fs.rmSync(v2, { recursive: true, force: true });
    }

    // 3. Tombstone pruning when file removed from disk + replacement file imports cleanly (Minor 4)
    const u3 = 'user-tombstone-prune';
    const v3 = makeTempVault();
    try {
      const p3 = path.join(v3, 'Ephemeral.md');
      fs.writeFileSync(p3, '# Ephemeral\n\nOld text.\n', 'utf8');
      await saveObsidianVaultConfig(u3, { enabled: true, vaultPath: v3, direction: 'import_only', includeMemory: false });
      await syncObsidianVault(u3);
      const createdId = [...mockNotes.values()].find((n) => n.userId === u3)!.id;
      mockNotes.delete(createdId);
      // Still on disk -> tombstoned
      const t1 = await syncObsidianVault(u3);
      expect(t1.skippedTombstoned).toBe(1);
      // Remove file from disk -> next sync prunes tombstone from sync-state
      fs.unlinkSync(p3);
      await syncObsidianVault(u3);
      const stAfterPrune = mockStore.get(`obsidian-vault-plugin/user/${u3}::sync-state`) as any;
      expect(stAfterPrune.entries[createdId]).toBeUndefined();
      // Creating a brand-new file at the same path now imports cleanly
      fs.writeFileSync(p3, '# Ephemeral\n\nFresh unrelated note.\n', 'utf8');
      const t2 = await syncObsidianVault(u3);
      expect(t2.importedNotes).toBe(1);
    } finally {
      fs.rmSync(v3, { recursive: true, force: true });
    }

    // 4. Oversize (>100k chars) body skipped without silent truncation + revision pruning caps at 50 (Minor 3)
    const u4 = 'user-body-and-revs';
    const v4 = makeTempVault();
    try {
      fs.writeFileSync(path.join(v4, 'LongBody.md'), `# Too Long\n\n${'a'.repeat(100_050)}\n`, 'utf8');
      await saveObsidianVaultConfig(u4, { enabled: true, vaultPath: v4, direction: 'import_only', includeMemory: false });
      const overRes = await syncObsidianVault(u4);
      expect(overRes.importedNotes).toBe(0);
      expect(overRes.skippedFiles).toBeGreaterThanOrEqual(1);

      // Seed 52 revisions for a live note and verify a vault edit prunes down to 50
      const pRev = path.join(v4, 'Revs.md');
      fs.writeFileSync(pRev, '# Revs\n\nv1.\n', 'utf8');
      await syncObsidianVault(u4);
      const revNote = [...mockNotes.values()].find((n) => n.userId === u4)!;
      for (let v = 2; v <= 55; v += 1) {
        mockRevisions.push({ id: `seed-${v}`, noteId: revNote.id, version: v, title: 'Revs', body: `v${v}` });
      }
      revNote.version = 55;
      fs.writeFileSync(pRev, '# Revs\n\nv56.\n', 'utf8');
      await syncObsidianVault(u4);
      const remaining = mockRevisions.filter((r) => r.noteId === revNote.id);
      expect(remaining.length).toBeLessThanOrEqual(50);
    } finally {
      fs.rmSync(v4, { recursive: true, force: true });
    }

    // 5. Directory symlink escape, exportSubdir traversal, traversal titles, and broadened secret filter (Notes)
    const u5 = 'user-escapes';
    const v5 = makeTempVault();
    const outsideDir = makeTempVault();
    try {
      fs.writeFileSync(path.join(outsideDir, 'Secret.md'), '# Outside\n\nMust never be read.\n', 'utf8');
      fs.symlinkSync(outsideDir, path.join(v5, 'LinkedDir'));
      const cfg5 = await saveObsidianVaultConfig(u5, {
        enabled: true,
        vaultPath: v5,
        direction: 'bidirectional',
        includeMemory: false,
        exportSubdir: '../../etc',
      });
      expect(cfg5.exportSubdir).toBe('Digby');
      mockNotes.set('note-trav-1', {
        id: 'note-trav-1', userId: u5, title: '../../etc/passwd', body: 'Safe', folder: '../escape',
        tags: [], pinned: false, version: 1, archivedAt: null, updatedAt: new Date(),
      });
      const r5 = await syncObsidianVault(u5);
      expect(r5.importedNotes).toBe(0); // directory symlink blocked
      expect(r5.exportedNotes).toBe(1); // traversal title sanitized strictly inside Digby/Notes/
      expect(fs.existsSync(path.join(outsideDir, 'passwd.md'))).toBe(false);

      // Broadened secret filter catches generic *_key and AIza... values
      const synthGoogleKey = ['AIza', 'X'.repeat(35)].join('');
      expect(isSensitiveMemoryFact('anthropic_key', 'plain')).toBe(true);
      expect(isSensitiveMemoryFact('google_key', 'plain')).toBe(true);
      expect(isSensitiveMemoryFact('notes', synthGoogleKey)).toBe(true);
      expect(isSensitiveMemoryFact('keyboard_layout', 'colemak')).toBe(false);
    } finally {
      fs.rmSync(v5, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('obsidian-vault HTTP routes', () => {
  let vaultDir: string;

  beforeEach(() => {
    mockStore.clear();
    mockNotes.clear();
    vaultDir = makeTempVault();
  });

  afterEach(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  function buildApp(role = 'USER', isChild = false) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: 'user-http-1', email: 'owner@example.test', role, isChild };
      next();
    });
    app.use('/api/digby', obsidianVaultRoutes);
    app.use(errorHandler);
    return app;
  }

  async function withServer<T>(app: express.Express, fn: (baseUrl: string) => Promise<T>): Promise<T> {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      return await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('rejects child accounts on all routes (rejectChild)', async () => {
    const app = buildApp('USER', true);
    await withServer(app, async (base) => {
      const r1 = await fetch(`${base}/api/digby/obsidian/status`);
      expect(r1.status).toBe(403);
      const r2 = await fetch(`${base}/api/digby/obsidian/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, vaultPath: vaultDir }),
      });
      expect(r2.status).toBe(403);
      const r3 = await fetch(`${base}/api/digby/obsidian/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(r3.status).toBe(403);
    });
  });

  it('rejects non-admin users on all routes (403) so regular users cannot configure or scan host directories', async () => {
    const app = buildApp('USER', false);
    await withServer(app, async (base) => {
      const r1 = await fetch(`${base}/api/digby/obsidian/status`);
      expect(r1.status).toBe(403);
      const r2 = await fetch(`${base}/api/digby/obsidian/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, vaultPath: vaultDir }),
      });
      expect(r2.status).toBe(403);
      const r3 = await fetch(`${base}/api/digby/obsidian/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(r3.status).toBe(403);
    });
  });

  it('allows admin to configure vault, check status, and trigger sync end-to-end', async () => {
    const app = buildApp('ADMIN', false);
    await withServer(app, async (base) => {
      const put = await fetch(`${base}/api/digby/obsidian/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          vaultPath: vaultDir,
          direction: 'bidirectional',
          includeMemory: false,
        }),
      });
      expect(put.status).toBe(200);
      const putJson = (await put.json()) as any;
      expect(putJson.data.config.vaultPath).toBe(path.resolve(vaultDir));

      const status = await fetch(`${base}/api/digby/obsidian/status`);
      expect(status.status).toBe(200);
      const statusJson = (await status.json()) as any;
      expect(statusJson.data.vaultAccessible).toBe(true);

      const sync = await fetch(`${base}/api/digby/obsidian/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(sync.status).toBe(200);
      const syncJson = (await sync.json()) as any;
      expect(syncJson.data.dryRun).toBe(true);

      const directStatus = await getObsidianVaultStatus('user-http-1');
      expect(directStatus.config?.enabled).toBe(true);
    });
  });
});
