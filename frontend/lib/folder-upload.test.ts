import { describe, expect, it } from 'vitest';
import {
  extractDroppedPayload,
  collectDirectoryInputFiles,
  packFolderToZipFile,
  type FsEntryLike,
} from './folder-upload';

function mkFile(name: string, content: string, relPath?: string): File {
  const f = new File([content], name, { type: 'text/plain' });
  if (relPath) Object.defineProperty(f, 'webkitRelativePath', { value: relPath });
  return f;
}

describe('folder-upload (Phase 1 native folder intake & ZIP packer)', () => {
  it('collectDirectoryInputFiles prunes .git, .digby, .env*, and node_modules client-side', () => {
    const picked = [
      mkFile('README.md', '# Hello', 'my-app/README.md'),
      mkFile('index.ts', 'export const x = 1;', 'my-app/src/index.ts'),
      mkFile('.env', 'SECRET=1', 'my-app/.env'),
      mkFile('.env.local', 'SECRET=2', 'my-app/.env.local'),
      mkFile('config', '[core]', 'my-app/.git/config'),
      mkFile('plan.md', 'secret', 'my-app/.digby/plan.md'),
      mkFile('a.js', 'module.exports={}', 'my-app/node_modules/pkg/a.js'),
      mkFile('.DS_Store', 'junk', 'my-app/.DS_Store'),
    ];
    const folder = collectDirectoryInputFiles(picked);
    expect(folder).not.toBeNull();
    expect(folder!.rootName).toBe('my-app');
    expect(folder!.files.map((x) => x.relPath)).toEqual(['my-app/README.md', 'my-app/src/index.ts']);
    expect(folder!.skippedCount).toBe(6);
  });

  it('extractDroppedPayload loops readEntries() past 100 entries and prunes ignored dirs before reading bytes', async () => {
    let secretRead = false;
    // Simulate Chrome's 100-entry chunked readEntries() behavior (125 files across 2 batches)
    const fileEntries: FsEntryLike[] = Array.from({ length: 125 }, (_, i) => ({
      isFile: true,
      isDirectory: false,
      name: `file-${String(i).padStart(3, '0')}.txt`,
      file: (cb) => cb(mkFile(`file-${i}.txt`, `content ${i}`)),
    }));
    const envEntry: FsEntryLike = {
      isFile: true,
      isDirectory: false,
      name: '.env',
      file: (cb) => {
        secretRead = true;
        cb(mkFile('.env', 'SHOULD_NEVER_BE_READ'));
      },
    };
    const gitDir: FsEntryLike = {
      isFile: false,
      isDirectory: true,
      name: '.git',
      createReader: () => {
        secretRead = true;
        return { readEntries: (cb) => cb([]) };
      },
    };
    const all = [...fileEntries, envEntry, gitDir];
    let cursor = 0;
    const rootDir: FsEntryLike = {
      isFile: false,
      isDirectory: true,
      name: 'big-folder',
      createReader: () => ({
        readEntries: (cb) => {
          const chunk = all.slice(cursor, cursor + 100);
          cursor += chunk.length;
          cb(chunk);
        },
      }),
    };

    const fakeTransfer = {
      items: [{ kind: 'file', webkitGetAsEntry: () => rootDir, getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer;

    const payload = await extractDroppedPayload(fakeTransfer);
    expect(payload.looseFiles).toHaveLength(0);
    expect(payload.folders).toHaveLength(1);
    expect(payload.folders[0].files).toHaveLength(125);
    expect(payload.folders[0].skippedCount).toBe(2);
    expect(secretRead).toBe(false);
  });

  it('packFolderToZipFile produces a valid PKZIP archive with preserved relative paths', async () => {
    const folder = collectDirectoryInputFiles([
      mkFile('README.md', '# Hello', 'demo/README.md'),
      mkFile('app.ts', 'console.log("ok")', 'demo/src/app.ts'),
    ])!;
    const zipFile = await packFolderToZipFile(folder);
    expect(zipFile.name).toBe('demo.zip');
    expect(zipFile.type).toBe('application/zip');
    const bytes = new Uint8Array(await zipFile.arrayBuffer());
    // Starts with PK local header signature 0x04034b50
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain('demo/README.md');
    expect(decoded).toContain('demo/src/app.ts');
    expect(decoded).toContain('console.log("ok")');
  });
});
