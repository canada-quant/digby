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

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    note: {
      findMany: jest.fn(async ({ where }: any) => {
        return [...mockNotes.values()]
          .filter((n) => n.userId === where.userId && (where.archivedAt === null ? n.archivedAt === null : true))
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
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
      updateMany: jest.fn(async ({ where, data }: any) => {
        const existing = mockNotes.get(where.id);
        if (!existing || existing.userId !== where.userId) return { count: 0 };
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

import {
  extractInlineTags,
  extractWikilinks,
  parseObsidianMarkdown,
  renderObsidianNote,
} from './obsidian-markdown';
import {
  getObsidianVaultStatus,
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

  it('configures vault, checks status, and triggers sync end-to-end', async () => {
    const app = buildApp();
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
